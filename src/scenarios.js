'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getNetwork } = require('./config');
const { parseAmount } = require('./format');

/**
 * Built-in simulator scenarios. Reserves are human-readable units.
 * Each scenario deliberately contains a price difference between two pools so that
 * the simulator has something to trade on the first round.
 */
const DEFAULT_SCENARIOS = {
  ethereum: {
    name: 'ethereum-weth-usdc',
    tokenX: 'WETH',
    tokenY: 'USDC',
    priceXUsd: 3000,
    priceYUsd: 1,
    nativeUsd: 3000,
    gasPriceGwei: 2,
    gasUnits: 450000,
    maxFlash: '200',
    paperNative: '10',
    pools: [
      { name: 'Uniswap V2', feeBps: 30, reserveX: '1000', reserveY: '3000000' },
      { name: 'SushiSwap', feeBps: 30, reserveX: '1200', reserveY: '3780000' },
    ],
  },
  bsc: {
    name: 'bsc-wbnb-usdt',
    tokenX: 'WBNB',
    tokenY: 'USDT',
    priceXUsd: 600,
    priceYUsd: 1,
    nativeUsd: 600,
    gasPriceGwei: 0.1,
    gasUnits: 450000,
    maxFlash: '200',
    paperNative: '10',
    pools: [
      { name: 'PancakeSwap V2', feeBps: 25, reserveX: '1000', reserveY: '600000' },
      { name: 'Biswap', feeBps: 10, reserveX: '900', reserveY: '567000' },
      { name: 'BakerySwap', feeBps: 30, reserveX: '800', reserveY: '480000' },
    ],
  },
  polygon: {
    name: 'polygon-wpol-usdc',
    tokenX: 'WPOL',
    tokenY: 'USDC',
    priceXUsd: 0.5,
    priceYUsd: 1,
    nativeUsd: 0.5,
    gasPriceGwei: 30,
    gasUnits: 450000,
    maxFlash: '500000',
    paperNative: '100',
    pools: [
      { name: 'QuickSwap', feeBps: 30, reserveX: '1000000', reserveY: '500000' },
      { name: 'SushiSwap', feeBps: 30, reserveX: '900000', reserveY: '472500' },
    ],
  },
  arbitrum: {
    name: 'arbitrum-weth-usdc',
    tokenX: 'WETH',
    tokenY: 'USDC',
    priceXUsd: 3000,
    priceYUsd: 1,
    nativeUsd: 3000,
    gasPriceGwei: 0.01,
    gasUnits: 450000,
    maxFlash: '200',
    paperNative: '10',
    pools: [
      { name: 'SushiSwap', feeBps: 30, reserveX: '1000', reserveY: '3000000' },
      { name: 'Camelot', feeBps: 30, reserveX: '1000', reserveY: '3150000' },
    ],
  },
  base: {
    name: 'base-weth-usdc',
    tokenX: 'WETH',
    tokenY: 'USDC',
    priceXUsd: 1500,
    priceYUsd: 1,
    nativeUsd: 1500,
    gasPriceGwei: 0.1,
    gasUnits: 450000,
    maxFlash: '200',
    paperNative: '10',
    pools: [
      { name: 'Uniswap V2', feeBps: 30, reserveX: '1000', reserveY: '1500000' },
      { name: 'PancakeSwap V3', feeBps: 5, reserveX: '1000', reserveY: '1575000' },
    ],
  },
  // Only used by the CLI simulator (the desktop app's Testnet mode reads live Sepolia chain state).
  sepolia: {
    name: 'sepolia-weth-usdc',
    tokenX: 'WETH',
    tokenY: 'USDC',
    priceXUsd: 3000,
    priceYUsd: 1,
    nativeUsd: 3000,
    gasPriceGwei: 0.001,
    gasUnits: 450000,
    maxFlash: '10',
    paperNative: '1',
    pools: [
      { name: 'Uniswap V2', feeBps: 30, reserveX: '1000', reserveY: '3000000' },
      { name: 'SushiSwap', feeBps: 30, reserveX: '900', reserveY: '2835000' },
    ],
  },
};

function _positiveNumber(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Scenario field "${name}" must be a positive number`);
  return n;
}

function _nonNegativeNumber(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Scenario field "${name}" must be a non-negative number`);
  return n;
}

/**
 * Loads and validates a scenario: the built-in one for the network, optionally merged
 * with a user JSON file (top-level keys override, `pools` replaces the pool list).
 */
function loadScenario(networkName, scenarioFile) {
  const network = getNetwork(networkName);
  let raw = JSON.parse(JSON.stringify(DEFAULT_SCENARIOS[network.id]));

  if (scenarioFile) {
    const file = path.resolve(scenarioFile);
    let custom;
    try {
      custom = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`Cannot read scenario file "${file}": ${err.message}`);
    }
    if (!custom || typeof custom !== 'object' || Array.isArray(custom)) {
      throw new Error('Scenario file must contain a JSON object');
    }
    raw = { ...raw, ...custom };
  }

  const tokenX = String(raw.tokenX || '').toUpperCase();
  const tokenY = String(raw.tokenY || '').toUpperCase();
  const metaX = network.tokens[tokenX];
  const metaY = network.tokens[tokenY];
  if (!metaX) throw new Error(`Scenario tokenX "${tokenX}" is not configured on ${network.id}`);
  if (!metaY) throw new Error(`Scenario tokenY "${tokenY}" is not configured on ${network.id}`);
  if (tokenX === tokenY) throw new Error('Scenario tokenX and tokenY must be different');

  if (!Array.isArray(raw.pools) || raw.pools.length < 2) {
    throw new Error('Scenario needs at least two pools');
  }

  const pools = raw.pools.map((p, i) => {
    const name = String(p.name || `Pool ${i + 1}`);
    const feeBps = Number(p.feeBps);
    if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10000) {
      throw new Error(`Pool "${name}": feeBps must be an integer between 0 and 9999`);
    }
    const reserveX = parseAmount(p.reserveX, metaX.decimals, `${name}.reserveX`);
    const reserveY = parseAmount(p.reserveY, metaY.decimals, `${name}.reserveY`);
    if (reserveX <= 0n || reserveY <= 0n) throw new Error(`Pool "${name}" reserves must be > 0`);
    return { name, feeBps, reserveX, reserveY };
  });

  return {
    name: String(raw.name || `custom-${network.id}`),
    networkId: network.id,
    tokenX: { symbol: tokenX, decimals: metaX.decimals },
    tokenY: { symbol: tokenY, decimals: metaY.decimals },
    priceXUsd: _positiveNumber(raw.priceXUsd, 'priceXUsd'),
    priceYUsd: _positiveNumber(raw.priceYUsd, 'priceYUsd'),
    nativeUsd: _positiveNumber(raw.nativeUsd, 'nativeUsd'),
    gasPriceGwei: _nonNegativeNumber(raw.gasPriceGwei, 'gasPriceGwei'),
    gasUnits: _positiveNumber(raw.gasUnits, 'gasUnits'),
    premiumBps: raw.premiumBps === undefined ? network.aave.premiumBps : _nonNegativeNumber(raw.premiumBps, 'premiumBps'),
    maxFlash: parseAmount(raw.maxFlash, metaX.decimals, 'maxFlash'),
    paperNative: parseAmount(raw.paperNative === undefined ? '10' : raw.paperNative, 18, 'paperNative'),
    pools,
    fromFile: Boolean(scenarioFile),
  };
}

module.exports = { DEFAULT_SCENARIOS, loadScenario };
