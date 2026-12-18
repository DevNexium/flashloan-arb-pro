#!/usr/bin/env node
'use strict';

/**
 * flashloan-arb CLI
 *   simulate   - "not real" mode: local paper trading, no wallet, no RPC, no transactions
 *   real scan  - read live chain reserves and report flash-loan arbitrage opportunities
 *   real run   - dry-run (eth_call) or --execute a real flash-loan arbitrage transaction
 *   deploy     - deploy FlashLoanArbitrage.sol (dry run unless --execute)
 *   compile    - compile the contract
 */

const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true });

const { DEFAULT_NETWORK } = require('../src/config');
const { c } = require('../src/logger');

const BOOLEAN_FLAGS = new Set(['random', 'reset', 'json', 'execute', 'help', 'version']);

const HELP = `
flashloan-arb - flash-loan arbitrage tool (Aave V3 flash loans + Uniswap V2 style DEX routers)

USAGE
  node scripts/cli.js <command> [options]
  (or via npm:  npm run simulate -- [options]   |   npm run scan -- [options])

COMMANDS
  simulate              PAPER MODE ("not real"): simulate trades on a local market model.
                        No wallet, no RPC, no transactions. State is saved in state/paper-<chain>.json.
  real scan             Read live DEX reserves from an RPC and report the best flash-loan arbitrage per pair.
                        Read-only: no private key needed, nothing is sent.
  real run              Build the route for one pair and simulate the actual contract call with eth_call
                        (dry run). Add --execute to broadcast a REAL transaction.
  bot observe           Start a headless WebSocket event collector (paper-only; no transaction signer).
  bot status|report     Read the local bot event log and paper telemetry.
  bot kill|unkill       Toggle the filesystem kill switch.
  deploy                Deploy FlashLoanArbitrage.sol to a network (dry run unless --execute).
  compile               Compile the contract into artifacts/FlashLoanArbitrage.json.
  help                  Show this help.

SIMULATE OPTIONS
  --network <name>      ethereum (default) | bsc | polygon | arbitrum
  --scenario <file>     Custom scenario JSON file (see README)
  --rounds <n>          Number of rounds to run in this session (default 1)
  --random              Inject a random price shock before every round
  --shock-bps <n>       Max shock size in basis points for --random (default 200 = +/-2%)
  --seed <n>            Seed for --random (reproducible runs)
  --reset               Reset the paper account and simulated pools
  --state-dir <dir>     Directory for paper state (default ./state)

REAL OPTIONS (scan and run)
  --network <name>      ethereum (default) | bsc | polygon | arbitrum   (env: CHAIN)
  --rpc <url>           RPC endpoint (else RPC_URL / RPC_URL_<CHAIN> env, else a public default)
  --asset <symbol>      Token to flash-borrow (default: pair base token, e.g. WETH or WBNB)
  --max-amount <n>      Cap the flash loan size (human units of the borrowed asset)
  --min-liquidity <usd> Ignore pools below this USD depth (default: network config, usually 10000)
  --json                Machine-readable JSON output

REAL SCAN OPTIONS
  --pairs <a/b,c/d>     Comma-separated pairs to scan (default: all configured pairs for the network)
  --contract <addr>     Deployed contract for eth_estimateGas (default: CONTRACT_ADDRESS env; falls
                        back to a conservative constant when unset)

REAL RUN OPTIONS
  --pair <BASE/QUOTE>   Pair to trade (default: first configured pair for the network)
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
  * real scan and real run (without --execute) only read the chain and simulate with eth_call.
  * real run --execute needs CONFIRM_REAL=yes, a funded PRIVATE_KEY that owns the contract, a deployed
    contract, and a successful eth_call preflight that is profitable after the flash premium and after
    estimated gas (estimated with eth_estimateGas and priced in the borrowed asset via a live quote).
  * The contract reverts atomically unless profit >= minProfit, so a bad trade costs gas only.

EXAMPLES
  node scripts/cli.js simulate
  node scripts/cli.js simulate --network bsc --rounds 5 --random --seed 7
  node scripts/cli.js real scan
  node scripts/cli.js real scan --network bsc --pairs WBNB/USDT,WBNB/USDC
  node scripts/cli.js real run --network ethereum --pair WETH/USDC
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

async function cmdRealRun(rest) {
  const { flags } = parseArgs(rest);
  assertKnownFlags(
    flags,
    ['network', 'rpc', 'pair', 'first', 'second', 'asset', 'amount', 'minProfit', 'maxAmount', 'minLiquidity', 'deadline', 'execute', 'contract', 'json'],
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
    throw new Error(`Unknown "real" subcommand "${sub}". Use "real scan" or "real run".`);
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
