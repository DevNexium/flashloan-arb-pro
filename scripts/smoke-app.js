#!/usr/bin/env node
'use strict';

/**
 * Headless end-to-end smoke test for the desktop UI.
 *
 *   npm run smoke
 *
 * Launches Electron hidden, lets the renderer load its real HTML/CSS/JS, then drives the actual UI:
 *   - checks the empty Sepolia testnet onboarding state (no fake $0.00, no junk values)
 *   - connects MetaMask through an in-memory mock wallet bridge, mints a faucet token, wraps ETH, deploys
 *     the contract, previews a route (eth_call simulation) and executes the arbitrage, then verifies the
 *     on-chain history rows, realised P&L hero figure and cumulative chart render from the mocked receipts
 *   - checks the borrow-asset selects only list tokens of the chosen pair
 *   - switches to the read-only Live scan tab, scans deterministic fixtures, and runs a dry run
 *
 * Uses throwaway state / profile folders so it never touches your real testnet state or settings.
 * FLASHLOAN_ARB_SMOKE_MOCK=1 uses deterministic fixtures for wallet, testnet, scan and dry-run flows. No public
 * RPC is needed, so this UI check remains reproducible when the network or RPC provider is unavailable.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const electronBinary = require('electron');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flashloan-arb-smoke-'));
const stateDir = path.join(tmp, 'state');
const userDataDir = path.join(tmp, 'user-data');

function cleanup() {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    // Electron may still be releasing files on Windows; the temp folder is safe to leave behind.
  }
}

console.log('Smoke-testing the desktop UI (hidden Electron window)...');
const res = spawnSync(electronBinary, [ROOT, '--smoke-test'], {
  cwd: ROOT,
  env: {
    ...process.env,
    FLASHLOAN_ARB_SMOKE: '1',
    FLASHLOAN_ARB_SMOKE_MOCK: '1',
    FLASHLOAN_ARB_STATE_DIR: stateDir,
    FLASHLOAN_ARB_USER_DATA: userDataDir,
  },
  encoding: 'utf8',
  timeout: 180000,
  windowsHide: true,
});

const stdout = res.stdout || '';
const line = stdout.split(/\r?\n/).find((l) => l.startsWith('SMOKE_RESULT '));

if (!line) {
  cleanup();
  console.error('No SMOKE_RESULT from Electron.');
  if (res.error) console.error(String(res.error));
  if (res.stderr) console.error(res.stderr.trim());
  if (stdout) console.error(stdout.trim());
  process.exit(res.status || 1);
}

let parsed = null;
try {
  parsed = JSON.parse(line.slice('SMOKE_RESULT '.length));
} catch (err) {
  cleanup();
  console.error('Could not parse SMOKE_RESULT:', err.message);
  console.error(line);
  process.exit(1);
}

cleanup();
console.log(JSON.stringify(parsed, null, 2));
if (!parsed || !parsed.ok) {
  if (res.stderr) console.error(res.stderr.trim().split(/\r?\n/).slice(-15).join('\n'));
  process.exit(1);
}
console.log('UI smoke test passed.');
