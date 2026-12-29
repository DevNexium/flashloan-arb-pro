#!/usr/bin/env node
'use strict';

/**
 * Flashloan-Arb-Pro CLI
 *   simulate   - "not real" mode: local paper trading, no wallet, no RPC, no transactions
 *   real scan  - read live chain reserves and report flash-loan arbitrage opportunities
 *   real sniper - read-only detection loop: report only routes positive after estimated gas
 *   real run   - dry-run (eth_call) or --execute a real flash-loan arbitrage transaction
 *   deploy     - deploy FlashLoanArbitrage.sol (dry run unless --execute)
 *   compile    - compile the contract
 */

const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true });

const { DEFAULT_NETWORK } = require('../src/config');
const { c } = require('../src/logger');

const BOOLEAN_FLAGS = new Set(['random', 'reset', 'json', 'execute', 'help', 'version', 'once']);

const HELP = `
Flashloan-Arb-Pro - flash-loan arbitrage research tool (Aave V3 + V2/V3-style DEXs)

USAGE
  node scripts/cli.js <command> [options]
  (or via npm:  npm run simulate -- [options]   |   npm run scan -- [options])

COMMANDS
  simulate              PAPER MODE ("not real"): simulate trades on a local market model.
                        No wallet, no RPC, no transactions. State is saved in state/paper-<chain>.json.
  real scan             Read live DEX reserves from an RPC and report the best flash-loan arbitrage per pair.
                        Read-only: no private key needed, nothing is sent.
  real watch            Stream live DEX Swap events for the configured pools over HTTP eth_getLogs
                        polling (read-only; optional --ws adds a pending router-call feed).
  real liq              Read-only Aave V3 liquidation scan: discover accounts from Pool activity
                        events (or take --user), filter by health factor, estimate liquidation
                        economics. Nothing is ever sent.
  real sniper           Read-only detection loop: repeatedly scans pairs and prints only routes that
                        are positive AFTER estimated gas. Never signs or sends anything; stage an
                        opportunity into the Trade ticket from the desktop Sniper tab.
  real run              Build the route for one pair and simulate the actual contract call with eth_call
                        (dry run). Add --execute to broadcast a REAL transaction.
  bot observe           Start a headless WebSocket event collector (paper-only; no transaction signer).
  bot status|report     Read the local bot event log and paper telemetry.
  bot kill|unkill       Toggle the filesystem kill switch.
  deploy                Deploy FlashLoanArbitrage.sol to a network (dry run unless --execute).
  compile               Compile the contract into artifacts/FlashLoanArbitrage.json.
  help                  Show this help.

SIMULATE OPTIONS
  --network <name>      base (default) | ethereum | bsc | polygon | arbitrum | sepolia
  --scenario <file>     Custom scenario JSON file (see README)
  --rounds <n>          Number of rounds to run in this session (default 1)
  --random              Inject a random price shock before every round
  --shock-bps <n>       Max shock size in basis points for --random (default 200 = +/-2%)
  --seed <n>            Seed for --random (reproducible runs)
  --reset               Reset the paper account and simulated pools
  --state-dir <dir>     Directory for paper state (default ./state)

REAL OPTIONS (scan, watch and run)
  --network <name>      base (default) | ethereum | bsc | polygon | arbitrum | sepolia   (env: CHAIN)
  --rpc <url>           RPC endpoint (else RPC_URL / RPC_URL_<CHAIN> env, else a public default)
  --asset <symbol>      Token to flash-borrow (default: pair base token, e.g. WETH or WBNB)
  --max-amount <n>      Cap the flash loan size (human units of the borrowed asset)
  --min-liquidity <usd> Ignore pools below this USD depth (default: network config, usually 10000)
  --json                Machine-readable JSON output

REAL SCAN OPTIONS
  --pairs <a/b,c/d>     Comma-separated pairs to scan (default: all configured pairs for the network)
  --contract <addr>     Deployed contract for eth_estimateGas (default: CONTRACT_ADDRESS env; falls
                        back to a conservative constant when unset)

REAL WATCH OPTIONS
  --pairs <a/b,c/d>     Comma-separated pairs whose pools are watched (default: all configured pairs)
  --interval <ms>       Poll interval, 250 to 600000 ms (default 4000)
  --from-block <n>      Start scanning at this block instead of the current head
  --duration <seconds>  Stop automatically after this many seconds (default: run until Ctrl+C)
  --max-failures <n>    Consecutive RPC failures before the watcher stops (default 5)
  --ws <url>            Optional WebSocket endpoint for a pending router-call feed (candidate
                        transactions only; nothing is decoded or sent)
  --json                One JSON object per swap on stdout (status goes to stderr)

REAL LIQ OPTIONS (Aave V3 liquidation scan - read-only)
  --network <name>      base (default) | ethereum | bsc | polygon | arbitrum | sepolia
  --rpc <url>           RPC endpoint (else RPC_URL / RPC_URL_<CHAIN> env, else a public default)
  --user <addr>         Scan one account instead of discovering candidates from Pool events
  --window-blocks <n>   Block window for activity discovery (default 3000, 1 to 1000000)
  --from-block <n>      Window start block (overrides --window-blocks)
  --to-block <n>        Window end block (default: current head)
  --min-hf <n>          Report accounts with health factor below this (default 1.0, so only
                        positions Aave would consider liquidatable)
  --max-candidates <n>  Max accounts checked per scan (default 100, 1 to 1000)
  --json                Machine-readable JSON output (includes the caveats list)

REAL SNIPER OPTIONS (read-only detection loop - there is no --execute flag)
  --pairs <a/b,c/d>     Comma-separated pairs to watch (default: all configured pairs for the network)
  --interval <ms>       Delay between scan cycles, 2000 to 600000 ms (default 15000)
  --min-net-bps <n>     Only report edges of at least this many basis points after gas (default 0)
  --min-net <amount>    Only report net-after-gas profit of at least this many borrowed-token units
  --dedupe <ms>         Suppress the same edge for this long after reporting it (default 30000)
  --max-failures <n>    Consecutive failed scan cycles before the loop stops (default 3)
  --scan-timeout <ms>   Per-pair scan timeout in milliseconds (default 120000)
  --seconds <n>         Stop automatically after this many seconds (default: run until Ctrl+C)
  --cycles <n>          Stop automatically after this many scan cycles
  --once                Run exactly one scan cycle and exit
  --contract <addr>     Deployed contract for eth_estimateGas (default: CONTRACT_ADDRESS env)
  --json                One JSON object per opportunity, then one sniper-summary line on stdout
                        (progress and status go to stderr)

REAL RUN OPTIONS
  --pair <BASE/QUOTE>   Pair to trade (default: first configured pair for the network)
  --route <A,B,C,A>     Trade one fixed multi-hop cycle instead of a pair, e.g.
                        --route WETH,USDC,CBBTC,WETH (separators: comma, "/" or a quoted ">").
                        Must start and end on the wrapped native token and every hop must be a
                        configured pair. Combines with --execute.
  --first <dex>         DEX for swap 1: borrowed asset -> other token (default: auto-select best route)
  --second <dex>        DEX for swap 2: other token -> borrowed asset (required with --first)
  --amount <n>          Fixed borrow size in borrowed asset (default: optimizer's best size)
  --min-profit <n>      On-chain profit floor in borrowed asset, enforced by the contract (profit after
                        repaying amount + premium). Default with --execute: estimated gas cost
                        converted into the borrowed asset (required if that conversion is unavailable).
  --deadline <seconds>  Swap deadline from now (default 180)
  --contract <addr>     Contract address (default: CONTRACT_ADDRESS env)
  --execute             ACTUALLY SEND THE TRANSACTION. Requires CONFIRM_REAL=yes in .env plus
                        PRIVATE_KEY (owner of the contract) and CONTRACT_ADDRESS.

DEPLOY OPTIONS
  --network <name>  --rpc <url>  --execute

SAFETY MODEL
  * simulate never touches the network.
  * real scan, real sniper, real liq and real run (without --execute) only read the chain and simulate
    with eth_call. real sniper never signs, approves or sends anything and has no --execute flag; it
    holds no private key. real liq never sends transactions, never touches a key, and never approves
    tokens. Their numbers are estimates at the scan block (live prices, estimated gas, no competition),
    not backtests and not guaranteed profits; a failed or reverted transaction still costs gas.
  * real run --execute needs CONFIRM_REAL=yes, a funded PRIVATE_KEY that owns the contract, a deployed
    contract, and a successful eth_call preflight that is profitable after the flash premium and after
    estimated gas (estimated with eth_estimateGas and priced in the borrowed asset via a live quote).
  * The contract reverts atomically unless profit >= minProfit, so a bad trade costs gas only.

EXAMPLES
  node scripts/cli.js simulate
  node scripts/cli.js simulate --network bsc --rounds 5 --random --seed 7
  node scripts/cli.js real scan
  node scripts/cli.js real scan --network bsc --pairs WBNB/USDT,WBNB/USDC
  node scripts/cli.js real watch --network base --pairs WETH/USDC,USDC/CBBTC
  node scripts/cli.js real sniper --network base --once
  node scripts/cli.js real sniper --network bsc --pairs WBNB/USDT --interval 20000 --min-net-bps 10 --seconds 300
  node scripts/cli.js real liq --network base --min-hf 1.05
  node scripts/cli.js real liq --network ethereum --user 0xYourAccountHere --json
  node scripts/cli.js real run --network ethereum --pair WETH/USDC
  node scripts/cli.js real run --network ethereum --route WETH,USDC,CBBTC,WETH
  node scripts/cli.js deploy --network ethereum
  node scripts/cli.js deploy --network ethereum --execute
  node scripts/cli.js real run --network ethereum --pair WETH/USDC --execute
`;

function toCamel(key) {
  return key.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (!arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '-v') {
      flags.version = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`Unknown option "${arg}"`);
    let key = arg.slice(2);
    let value;
    const eq = key.indexOf('=');
    if (eq !== -1) {
      value = key.slice(eq + 1);
      key = key.slice(0, eq);
    } else if (BOOLEAN_FLAGS.has(key)) {
      value = true;
    } else {
      value = argv[i + 1];
      if (value === undefined || (value.startsWith('--') && value.length > 2)) {
        throw new Error(`Missing value for --${key}`);
      }
      i += 1;
    }
    key = toCamel(key);
    if (key === 'pair') {
      if (!Array.isArray(flags.pair)) flags.pair = [];
      flags.pair.push(value);
    } else {
      flags[key] = value;
    }
  }
  return { flags, positional };
}

function assertKnownFlags(flags, allowed, command) {
  const unknown = Object.keys(flags).filter((k) => !allowed.includes(k) && k !== 'help');
  if (unknown.length > 0) {
    throw new Error(`Unknown option(s) for "${command}": ${unknown.map((k) => '--' + k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())).join(', ')}`);
  }
}

function intOption(value, name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`--${name} must be an integer between ${min} and ${max} (got "${value}")`);
  }
  return n;
}

function networkOption(flags) {
  return flags.network || process.env.CHAIN || DEFAULT_NETWORK;
}

async function cmdSimulate(rest) {
  const { flags } = parseArgs(rest);
  assertKnownFlags(flags, ['network', 'scenario', 'rounds', 'random', 'shockBps', 'seed', 'reset', 'stateDir', 'json'], 'simulate');
  const { runSimulation } = require('../src/simulator');
  const result = runSimulation({
    networkName: networkOption(flags),
    scenarioFile: flags.scenario,
    rounds: flags.rounds !== undefined ? intOption(flags.rounds, 'rounds', { min: 1, max: 10000 }) : 1,
    random: flags.random === true,
    shockBps: flags.shockBps !== undefined ? intOption(flags.shockBps, 'shock-bps', { min: 0, max: 9000 }) : 200,
    seed: flags.seed !== undefined ? intOption(flags.seed, 'seed', { min: 0, max: 0xffffffff }) : undefined,
    reset: flags.reset === true,
    stateDir: flags.stateDir,
    quiet: flags.json === true,
  });
  if (flags.json === true) {
    const { state, summary, scenario } = result;
    const big = (v) => v.toString();
    process.stdout.write(
      JSON.stringify(
        {
          mode: 'paper',
          network: scenario.networkId,
          scenario: scenario.name,
          rounds: summary.rounds,
          trades: state.trades,
          paperAccount: {
            baseBalance: big(state.baseBalance),
            nativeBalance: big(state.nativeBalance),
            totalProfitBase: big(state.totalProfitBase),
            totalGasSpent: big(state.totalGasSpent),
          },
        },
        null,
        2
      ) + '\n'
    );
  }
}

async function cmdRealScan(rest) {
  const { flags } = parseArgs(rest);
  assertKnownFlags(flags, ['network', 'rpc', 'pairs', 'pair', 'asset', 'maxAmount', 'minLiquidity', 'contract', 'json', 'scanTimeout'], 'real scan');
  const { scan } = require('../src/real');
  const pairs = [];
  if (flags.pairs) pairs.push(...String(flags.pairs).split(',').map((s) => s.trim()).filter(Boolean));
  if (Array.isArray(flags.pair)) pairs.push(...flags.pair);
  await scan({
    networkName: networkOption(flags),
    rpcUrl: flags.rpc,
    pairs,
    assetSymbol: flags.asset,
    maxAmountHuman: flags.maxAmount,
    minLiquidityUsd: flags.minLiquidity !== undefined ? Number(flags.minLiquidity) : undefined,
    scanTimeoutMs: flags.scanTimeout !== undefined ? Number(flags.scanTimeout) : undefined,
    onProgress: flags.json ? undefined : ({ done, total, pair }) => console.error(`Scan progress: ${done}/${total} pairs (${pair})`),
    contractAddress: flags.contract,
    json: flags.json === true,
  });
}

function _watchPairLabels(flags) {
  const pairs = [];
  if (flags.pairs) pairs.push(...String(flags.pairs).split(',').map((s) => s.trim()).filter(Boolean));
  if (Array.isArray(flags.pair)) pairs.push(...flags.pair);
  return pairs;
}

async function cmdRealWatch(rest) {
  const { flags } = parseArgs(rest);
  assertKnownFlags(flags, ['network', 'rpc', 'pairs', 'pair', 'interval', 'fromBlock', 'duration', 'maxFailures', 'ws', 'json'], 'real watch');
  const { getNetwork } = require('../src/config');
  const { createProvider } = require('../src/chain');
  const { discoverPools, SwapWatcher, PendingRouterWatcher } = require('../src/watcher');

  const network = getNetwork(networkOption(flags));
  const json = flags.json === true;
  const provider = await createProvider(network, flags.rpc);

  const { pools, errors } = await discoverPools({ provider, network, pairs: _watchPairLabels(flags) });
  for (const err of errors) {
    console.error(`Watch discovery warning: ${err.pair || '?'}${err.venue ? `/${err.venue}` : ''}: ${err.error}`);
  }
  if (pools.length === 0) {
    throw new Error(`No watchable pools found on ${network.id} (discovery reported ${errors.length} error(s))`);
  }
  const venues = new Set(pools.map((p) => p.venueId));
  const pairsWatched = new Set(pools.map((p) => p.pairLabel));
  console.error(
    `Watching ${pools.length} pools across ${venues.size} venue(s) on ${network.id} ` +
      `for ${pairsWatched.size} pair(s) [${[...pairsWatched].join(', ')}] - read-only, Ctrl+C to stop.`
  );

  const watcher = new SwapWatcher({
    provider,
    pools,
    intervalMs: flags.interval !== undefined ? intOption(flags.interval, 'interval', { min: 250, max: 600000 }) : undefined,
    maxFailures: flags.maxFailures !== undefined ? intOption(flags.maxFailures, 'max-failures', { min: 1, max: 100 }) : undefined,
  });

  let pending = null;
  const onSwap = (swap) => {
    if (json) {
      process.stdout.write(`${JSON.stringify(swap)}\n`);
      return;
    }
    const time = new Date().toISOString().slice(11, 19);
    const shortTx = swap.txHash ? `${swap.txHash.slice(0, 10)}â€¦${swap.txHash.slice(-4)}` : '?';
    process.stdout.write(
      `${time}  ${swap.pair}  ${swap.dexName}  ${swap.tokenIn.symbol} â†’ ${swap.tokenOut.symbol}  ` +
        `${swap.amountIn} â†’ ${swap.amountOut}  (block ${swap.blockNumber} #${swap.logIndex} ${shortTx})\n`
    );
  };
  watcher.on('swap', onSwap);
  watcher.on('failure', ({ failures, message }) => {
    console.error(`Watch RPC failure ${failures}/${watcher.maxFailures}: ${message}`);
  });

  await watcher.start({ fromBlock: flags.fromBlock !== undefined ? intOption(flags.fromBlock, 'from-block', { min: 0 }) : undefined });

  if (flags.ws) {
    const { enabledVenues } = require('../src/config');
    pending = new PendingRouterWatcher({ wsUrl: String(flags.ws), routers: enabledVenues(network).map((d) => d.router) });
    pending.on('candidate', (c) => {
      if (json) {
        process.stdout.write(`${JSON.stringify(c)}\n`);
        return;
      }
      process.stdout.write(`${new Date().toISOString().slice(11, 19)}  PENDING  ${c.method}  ${c.to}  ${c.txHash}\n`);
    });
    pending.on('failure', ({ message }) => console.error(`Pending feed failure: ${message}`));
    await pending.start();
    console.error(`Pending router-call feed connected (${pending.routers.size} routers via ${String(flags.ws).replace(/\/\/[^@]*@/, '//***@')}).`);
  }

  let durationTimer = null;
  const stopAll = async (reason) => {
    if (durationTimer) clearTimeout(durationTimer);
    durationTimer = null;
    if (pending) await pending.stop(reason);
    await watcher.stop(reason);
  };
  if (flags.duration !== undefined) {
    const seconds = intOption(flags.duration, 'duration', { min: 1, max: 86400 });
    durationTimer = setTimeout(() => void stopAll('duration'), seconds * 1000);
  }

  const onSigint = () => {
    console.error('\nStopping watch...');
    void stopAll('sigint');
  };
  process.on('SIGINT', onSigint);
  try {
    while (watcher.running) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } finally {
    process.off('SIGINT', onSigint);
    if (watcher.running || (pending && pending.running)) await stopAll('done');
  }

  const summary = watcher.status();
  const summaryOut = {
    type: 'watch-summary',
    network: network.id,
    pools: summary.pools,
    swaps: summary.swaps,
    lastBlock: summary.lastBlock,
    failures: summary.failures,
    stopReason: summary.stopReason,
    pendingCandidates: pending ? pending.status().candidates : 0,
    lastError: summary.lastError,
  };
  if (json) {
    process.stdout.write(`${JSON.stringify(summaryOut)}\n`);
  } else {
    console.error(
      `Watch stopped (${summary.stopReason || 'done'}): ${summary.swaps} swap(s) across ${summary.pools} pool(s), ` +
        `last block ${summary.lastBlock}, ${summary.failures} failure(s)` +
        (pending ? `, ${summaryOut.pendingCandidates} pending candidate(s)` : '') +
        (summary.lastError ? `, last error: ${summary.lastError}` : '')
    );
  }
}

async function cmdRealSniper(rest) {
  const { flags } = parseArgs(rest);
  if (flags.help === true) {
    console.log(HELP);
    return;
  }
  // Deliberately no --execute flag: the sniper is a read-only detection loop. Execution stays manual
  // (desktop: stage into the Trade ticket and confirm in MetaMask; CLI: real run --execute).
  assertKnownFlags(
    flags,
    [
      'network',
      'rpc',
      'pairs',
      'pair',
      'asset',
      'maxAmount',
      'minLiquidity',
      'minNet',
      'minNetBps',
      'interval',
      'seconds',
      'cycles',
      'once',
      'maxFailures',
      'dedupe',
      'scanTimeout',
      'contract',
      'json',
    ],
    'real sniper'
  );
  const { SniperEngine, DECIMAL_RE } = require('../src/sniper');
  const { getNetwork } = require('../src/config');
  const network = getNetwork(networkOption(flags));
  const json = flags.json === true;

  const limitFlags = ['seconds', 'cycles', 'once'].filter((k) => flags[k] !== undefined);
  if (limitFlags.length > 1) throw new Error('Use only one of --seconds, --cycles or --once.');
  if (flags.minNetBps !== undefined) {
    const bps = Number(flags.minNetBps);
    if (!Number.isFinite(bps) || bps < 0) throw new Error(`--min-net-bps must be a non-negative number (got "${flags.minNetBps}")`);
  }
  if (flags.minNet !== undefined && !DECIMAL_RE.test(String(flags.minNet))) {
    throw new Error(`--min-net must be a non-negative decimal amount in borrowed-token units (got "${flags.minNet}")`);
  }

  const intervalMs = flags.interval !== undefined ? intOption(flags.interval, 'interval', { min: 2000, max: 600000 }) : undefined;
  const scanTimeoutMs = flags.scanTimeout !== undefined ? intOption(flags.scanTimeout, 'scan-timeout', { min: 1000, max: 600000 }) : undefined;
  const dedupeWindowMs = flags.dedupe !== undefined ? intOption(flags.dedupe, 'dedupe', { min: 0, max: 3600000 }) : undefined;
  const maxConsecutiveFailures = flags.maxFailures !== undefined ? intOption(flags.maxFailures, 'max-failures', { min: 1, max: 100 }) : undefined;
  const once = flags.once === true;
  const cyclesLimit = flags.cycles !== undefined ? intOption(flags.cycles, 'cycles', { min: 1, max: 100000 }) : once ? 1 : null;
  const secondsLimit = flags.seconds !== undefined ? intOption(flags.seconds, 'seconds', { min: 1, max: 86400 }) : null;

  const engine = new SniperEngine({
    networkName: network.id,
    pairs: _watchPairLabels(flags),
    assetSymbol: flags.asset,
    maxAmountHuman: flags.maxAmount,
    minLiquidityUsd: flags.minLiquidity !== undefined ? Number(flags.minLiquidity) : undefined,
    minNetBps: flags.minNetBps !== undefined ? Number(flags.minNetBps) : undefined,
    minNetHuman: flags.minNet !== undefined ? String(flags.minNet) : undefined,
    intervalMs,
    scanTimeoutMs,
    dedupeWindowMs,
    maxConsecutiveFailures,
    rpcUrl: flags.rpc,
    contractAddress: flags.contract,
  });

  if (!json) {
    console.error(
      `Sniper watching ${network.id} [${engine.pairs.join(', ')}] - read-only: no key, nothing is signed or sent. ` +
        'Only routes positive after estimated gas are reported; estimates are not guarantees. Ctrl+C to stop.'
    );
  }

  engine.on('opportunity', (o) => {
    if (json) {
      process.stdout.write(`${JSON.stringify({ type: 'opportunity', ...o })}\n`);
      return;
    }
    const stage = o.stage
      ? `  stage: pair ${o.stage.pair}, borrow ${o.stage.amountHuman} ${o.stage.assetSymbol}, min profit ${o.stage.minProfitHuman} ${o.stage.assetSymbol} (desktop Sniper tab -> Stage in Trade)`
      : '';
    process.stdout.write(
      `${new Date().toISOString().slice(11, 19)}  ${o.pair}  ${o.routeLabel}  borrow ${o.amountInHuman} ${o.flashAsset}  ` +
        `+${o.netAfterGasHuman} ${o.flashAsset} after gas  (${o.netAfterGasBpsText}, block ${o.blockNumber === null ? '?' : o.blockNumber})${stage}\n`
    );
  });
  engine.on('failure', ({ failures, message }) => {
    console.error(`Sniper scan failure ${failures}/${engine.maxConsecutiveFailures}: ${message}`);
  });
  engine.on('status', (st) => {
    if (st.stopReason === 'circuit-breaker') {
      console.error(
        `Sniper stopped by the circuit breaker after ${st.consecutiveFailures} consecutive failed scan cycle(s): ${st.lastError || 'scan failure'}`
      );
      return;
    }
    if (!json) {
      const s = st.lastSummary || {};
      console.error(
        `cycle ${st.cycles}: ${s.pairs ?? 0} pair(s), ${s.profitableRows ?? 0} positive after gas, ${s.eligible ?? 0} over threshold, ` +
          `${s.emitted ?? 0} new [ok ${st.scansOk}, failed ${st.scansFailed}]` +
          (st.lastError ? `, last error: ${st.lastError}` : '')
      );
    }
    if (st.running && cyclesLimit !== null && st.cycles >= cyclesLimit) void engine.stop('cycles');
  });

  let timer = null;
  const onSigint = () => {
    console.error('\nStopping sniper...');
    void engine.stop('sigint');
  };
  try {
    if (once) {
      await engine.runOnce();
    } else {
      const stopped = new Promise((resolve) => engine.once('stopped', resolve));
      process.once('SIGINT', onSigint);
      await engine.start();
      if (secondsLimit !== null) timer = setTimeout(() => void engine.stop('duration'), secondsLimit * 1000);
      await stopped;
    }
  } finally {
    if (timer) clearTimeout(timer);
    process.off('SIGINT', onSigint);
    if (engine.running) await engine.stop('done');
  }

  const status = engine.status();
  const summary = {
    type: 'sniper-summary',
    network: network.id,
    pairs: engine.pairs,
    cycles: status.cycles,
    scansOk: status.scansOk,
    scansFailed: status.scansFailed,
    opportunities: status.opportunities,
    lastBlock: status.lastBlock,
    stopReason: once ? 'once' : status.stopReason || 'done',
    lastError: status.lastError,
    readOnly: true,
  };
  if (json) {
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } else {
    console.error(
      `Sniper stopped (${summary.stopReason}): ${summary.cycles} cycle(s), ${summary.scansOk} ok, ${summary.scansFailed} failed, ` +
        `${summary.opportunities} opportunity(ies) after gas, last block ${summary.lastBlock === null ? '?' : summary.lastBlock}` +
        (summary.lastError ? `, last error: ${summary.lastError}` : '')
    );
    if (summary.opportunities > 0) {
      console.error(
        'Estimates only - nothing was sent. To act on a pair opportunity, stage it in the desktop Sniper tab and confirm the transaction in MetaMask.'
      );
    }
  }
  if (summary.stopReason === 'circuit-breaker' || summary.scansOk === 0) process.exitCode = 1;
}

async function cmdRealLiq(rest) {
  const { flags } = parseArgs(rest);
  assertKnownFlags(flags, ['network', 'rpc', 'user', 'windowBlocks', 'fromBlock', 'toBlock', 'minHf', 'maxCandidates', 'json'], 'real liq');
  const { scanLiquidations } = require('../src/liquidations');
  const { fmtUsd, fmtAmount } = require('../src/format');
  const json = flags.json === true;

  const result = await scanLiquidations({
    networkName: networkOption(flags),
    rpcUrl: flags.rpc,
    user: flags.user,
    windowBlocks: flags.windowBlocks !== undefined ? intOption(flags.windowBlocks, 'window-blocks', { min: 1, max: 1000000 }) : undefined,
    fromBlock: flags.fromBlock !== undefined ? intOption(flags.fromBlock, 'from-block', { min: 0 }) : undefined,
    toBlock: flags.toBlock !== undefined ? intOption(flags.toBlock, 'to-block', { min: 0 }) : undefined,
    minHealthFactor: flags.minHf !== undefined ? String(flags.minHf) : undefined,
    maxCandidates: flags.maxCandidates !== undefined ? intOption(flags.maxCandidates, 'max-candidates', { min: 1, max: 1000 }) : undefined,
    onProgress: json ? undefined : (p) => console.error(`liq ${p.stage}...`),
  });

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  const source = result.discovery ? `${result.discovery.events} activity event(s)` : 'explicit account';
  console.log(
    `Aave V3 liquidation scan on ${result.network} (block ${result.blockNumber}, window ${result.range.fromBlock}..${result.range.toBlock}): ` +
      `${result.candidates} candidate(s) from ${source}.`
  );
  for (const err of result.errors) {
    console.error(`liq warning: ${err.stage}${err.user ? ` ${err.user}` : ''}${err.asset ? ` ${err.asset}` : ''}: ${err.message}`);
  }
  if (result.positions.length === 0) {
    console.log('No seizable positions below the health-factor threshold found.');
  }
  for (const position of result.positions) {
    const eMode = position.eModeCategory > 0 ? `eMode ${position.eModeCategory}${position.eModeLabel ? ` (${position.eModeLabel})` : ''}` : 'eMode -';
    console.log(
      `\nHF ${position.healthFactor.toFixed(4)}  ${position.user}  collateral ${fmtUsd(position.totalCollateralUsd)}  ` +
        `debt ${fmtUsd(position.totalDebtUsd)}  threshold ${position.liquidationThresholdBps / 100}%  ${eMode}`
    );
    const best = position.pairs[0];
    console.log(
      `  best: repay ${fmtAmount(best.debtToCover, best.debt.decimals)} ${best.debt.symbol} -> ` +
        `seize ${fmtAmount(best.seizedCollateral, best.collateral.decimals)} ${best.collateral.symbol}, ` +
        `est. bonus ${fmtUsd(best.estimatedBonusUsd)} before gas (close factor ${best.closeFactorBps / 100}%)` +
        (best.eModeBonusApplied ? ' [eMode bonus applied, fee waived]' : '') +
        (position.pairs.length > 1 ? ` (+${position.pairs.length - 1} more debt/collateral combination(s))` : '')
    );
  }
  console.log(`\n${result.positions.length} position(s) below health factor reported at block ${result.blockNumber}. Caveats:`);
  for (const caveat of result.caveats) console.log(`  * ${caveat}`);
}

async function cmdRealRun(rest) {
  const { flags } = parseArgs(rest);
  assertKnownFlags(
    flags,
    ['network', 'rpc', 'pair', 'route', 'first', 'second', 'asset', 'amount', 'minProfit', 'maxAmount', 'minLiquidity', 'deadline', 'execute', 'contract', 'json'],
    'real run'
  );
  if (Array.isArray(flags.pair) && flags.pair.length > 1) {
    throw new Error('real run takes a single --pair; use "real scan" to scan several pairs');
  }
  const { run } = require('../src/real');
  await run({
    networkName: networkOption(flags),
    rpcUrl: flags.rpc,
    pair: Array.isArray(flags.pair) ? flags.pair[0] : flags.pair,
    route: flags.route,
    first: flags.first,
    second: flags.second,
    assetSymbol: flags.asset,
    amountHuman: flags.amount,
    minProfitHuman: flags.minProfit,
    maxAmountHuman: flags.maxAmount,
    minLiquidityUsd: flags.minLiquidity !== undefined ? Number(flags.minLiquidity) : undefined,
    execute: flags.execute === true,
    deadlineSeconds: flags.deadline !== undefined ? intOption(flags.deadline, 'deadline', { min: 10, max: 3600 }) : undefined,
    contractAddress: flags.contract,
    json: flags.json === true,
  });
}

async function cmdBot(rest) {
  const { flags, positional } = parseArgs(rest);
  const action = positional[0] || 'status';
  assertKnownFlags(flags, ['ws', 'stateDir', 'maxFailures', 'json'], `bot ${action}`);
  const fs = require('node:fs');
  const path = require('node:path');
  const { WebSocketProvider } = require('ethers');
  const { BotRuntime, readEvents, rpcLabel } = require('../packages/bot');
  const stateDir = path.resolve(flags.stateDir || process.env.BOT_STATE_DIR || path.join(ROOT, 'state', 'bot'));
  const killPath = path.join(stateDir, 'KILL');
  const logPath = path.join(stateDir, 'events.jsonl');
  const print = (data) => process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);

  if (action === 'status' || action === 'report') {
    const events = readEvents(logPath);
    const started = events.filter((event) => event.type === 'bot-started').length;
    const decisions = events.filter((event) => event.type === 'decision').length;
    const errors = events.filter((event) => event.type === 'stage-error').length;
    print({ mode: 'paper', killSwitchActive: fs.existsSync(killPath), sessions: started, decisions, errors, events: events.length, logPath });
    return;
  }
  if (action === 'kill' || action === 'unkill') {
    fs.mkdirSync(stateDir, { recursive: true });
    if (action === 'kill') fs.writeFileSync(killPath, `${new Date().toISOString()}\n`, { mode: 0o600 });
    else if (fs.existsSync(killPath)) fs.unlinkSync(killPath);
    print({ killSwitchActive: action === 'kill', path: killPath });
    return;
  }
  if (action !== 'observe') throw new Error(`Unknown bot action "${action}". Use observe, status, report, kill, or unkill.`);

  const ws = flags.ws || process.env.BOT_WS_URL;
  if (!ws) throw new Error('Set BOT_WS_URL or pass --ws with a WebSocket RPC endpoint to run the headless observer.');
  const provider = new WebSocketProvider(ws);
  provider._flashloanRpcLabel = rpcLabel(ws);
  const addresses = String(process.env.BOT_POOL_ADDRESSES || '').split(',').map((item) => item.trim()).filter(Boolean);
  const runtime = new BotRuntime({ provider, stateDir, maxFailures: flags.maxFailures });
  await runtime.start({ addresses });
  console.log(`Headless observer running (${provider._flashloanRpcLabel}); paper-only. Ctrl+C stops it.`);
  const shutdown = async () => {
    await runtime.stop('process-signal');
    try { await provider.destroy(); } catch {}
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await new Promise((resolve, reject) => {
    provider.websocket?.on('error', reject);
    runtime.once('error', reject);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP);
    return;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(require('../package.json').version);
    return;
  }

  if (command === 'simulate' || command === 'sim' || command === 'paper') {
    await cmdSimulate(argv.slice(1));
    return;
  }

  if (command === 'real') {
    const sub = argv[1];
    if (sub === 'scan' || sub === '--help' || sub === '-h' || !sub) {
      if (sub === 'scan') return cmdRealScan(argv.slice(2));
      console.log(HELP);
      return;
    }
    if (sub === 'run') return cmdRealRun(argv.slice(2));
    if (sub === 'watch') return cmdRealWatch(argv.slice(2));
    if (sub === 'liq') return cmdRealLiq(argv.slice(2));
    if (sub === 'sniper') return cmdRealSniper(argv.slice(2));
    throw new Error(`Unknown "real" subcommand "${sub}". Use "real scan", "real sniper", "real watch", "real liq" or "real run".`);
  }

  if (command === 'bot') {
    await cmdBot(argv.slice(1));
    return;
  }

  if (command === 'deploy') {
    await require('./deploy').main(argv.slice(1));
    return;
  }

  if (command === 'compile') {
    const { compile } = require('./compile');
    const artifact = compile();
    console.log(`Compiled FlashLoanArbitrage with solc ${artifact.compiler.version} -> artifacts/FlashLoanArbitrage.json`);
    return;
  }

  throw new Error(`Unknown command "${command}". Run "node scripts/cli.js help" for usage.`);
}

main().catch((err) => {
  if (!err.userFacing) {
    console.error(c.red(`\n  Error: ${err.message}\n`));
  }
  process.exitCode = 1;
});
