'use strict';

/**
 * Test helper: compiles contracts/mocks/Mocks.sol with solc-js and runs a local Hardhat EVM node
 * (Hardhat is only used as a local in-memory EVM for contract tests - nothing is broadcast).
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const solc = require('solc');

const ROOT = path.resolve(__dirname, '..', '..');
const MOCKS_SOURCE = path.join(ROOT, 'contracts', 'mocks', 'Mocks.sol');

// Well-known deterministic accounts of a fresh Hardhat node (its default test mnemonic).
const HARDHAT_KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
];

function compileMocks() {
  const source = fs.readFileSync(MOCKS_SOURCE, 'utf8');
  const input = {
    language: 'Solidity',
    sources: { 'Mocks.sol': { content: source } },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'paris',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (output.errors || []).filter((e) => e.severity === 'error');
  if (errors.length > 0) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  const contracts = output.contracts['Mocks.sol'];
  const result = {};
  for (const [name, c] of Object.entries(contracts)) {
    result[name] = { abi: c.abi, bytecode: '0x' + c.evm.bytecode.object };
  }
  return result;
}

async function rpc(url, method, params = []) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || 'RPC error');
  return json.result;
}

async function startHardhatNode(port, extraArgs = []) {
  const cli = path.join(ROOT, 'node_modules', 'hardhat', 'internal', 'cli', 'bootstrap.js');
  if (!fs.existsSync(cli)) {
    throw new Error('hardhat is not installed - run "npm install" before running the EVM contract tests');
  }
  const child = spawn(
    process.execPath,
    [cli, 'node', '--hostname', '127.0.0.1', '--port', String(port), ...extraArgs],
    {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HARDHAT_DISABLE_TELEMETRY_PROMPT: 'true' },
    }
  );
  let output = '';
  child.stdout.on('data', (d) => {
    output += d.toString();
  });
  child.stderr.on('data', (d) => {
    output += d.toString();
  });

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90000;
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`hardhat node exited early (code ${child.exitCode}):\n${output}`);
    }
    try {
      await rpc(url, 'eth_blockNumber');
      ready = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (!ready) {
    child.kill();
    throw new Error(`hardhat node did not become ready on ${url}:\n${output}`);
  }

  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  return { url, stop, output: () => output };
}

/** Starts a local Hardhat node forked from `forkUrl` at the latest block. */
async function startHardhatFork(port, forkUrl) {
  const node = await startHardhatNode(port, ['--fork', forkUrl]);
  // Hardhat 2.30 (EDR) only knows hardfork activation history for Ethereum mainnet/testnets.
  // Without a local block, `latest` resolves to the remote fork block and every eth_call fails
  // with "No known hardfork for execution on historical block ..." on BSC/Polygon/Arbitrum.
  // Mining one empty block makes `latest` a local block (same state as the fork block) so reads
  // execute with the configured hardfork. Assertions are unchanged; only the fork block itself
  // remains inaccessible by explicit block number, which this suite never uses.
  try {
    await rpc(node.url, 'evm_mine', []);
  } catch (err) {
    await node.stop();
    throw new Error(`hardhat fork did not accept the initial evm_mine: ${err.message}`);
  }
  return node;
}

module.exports = { compileMocks, startHardhatNode, startHardhatFork, rpc, HARDHAT_KEYS };
